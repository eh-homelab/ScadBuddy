"""A camera still's signed URL (#10852): a link to one still of one printer that a browser can
load with no session, for a push notice's image. Core serves it and checks it
(`tools/go/core/internal/stillurl`), and signs it for its copy of ``GET …/push/waiting``; this
copy signs it for `api/crud_agent_notify.py` ``push_waiting``. Both are held to
`tests/fixtures/still-url-vectors.json`.

The URL is ``/api/v1/printers/{printer_id}/camera/stills/{name}/signed?expires=&signature=``,
``signature`` the hex HMAC-SHA256 of ``"camera-still\\n" + printer + "\\n" + name + "\\n" +
expires`` under a key HKDF derives from the KEK (:data:`STILL_URL_KEY_INFO`). It names one
still of one printer and lives :data:`STILL_URL_LIFE_S` (Go's ``Life``, which says why). Never
log one.
"""

from __future__ import annotations

import hashlib
import hmac
from typing import Final
from urllib.parse import quote

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from scadbuddy.core.secrets import Kek

#: The HKDF label of :func:`still_url_key` (Go's ``KeyInfo``).
STILL_URL_KEY_INFO: Final = b"scadbuddy:camera:still-url:v1"
#: How long a URL lives, in seconds (Go's ``Life``).
STILL_URL_LIFE_S: Final = 20 * 60
_LABEL: Final = "camera-still"


def still_url_key(kek: Kek) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=STILL_URL_KEY_INFO).derive(
        kek.key
    )


def still_url_mac(key: bytes, printer: str, name: str, expires: str) -> str:
    message = "\n".join((_LABEL, printer, name, expires)).encode("utf-8")
    return hmac.new(key, message, hashlib.sha256).hexdigest()


def sign_still_url(key: bytes, printer: str, name: str, expiry: int) -> str:
    """The still's signed URL, a path and its query, that expires at ``expiry`` (Unix seconds)."""
    expires = str(expiry)
    path = f"/api/v1/printers/{quote(printer, safe='')}/camera/stills/{quote(name, safe='')}/signed"
    return f"{path}?expires={expires}&signature={still_url_mac(key, printer, name, expires)}"

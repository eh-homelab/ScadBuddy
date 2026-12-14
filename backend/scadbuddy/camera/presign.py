"""Presigned GET URLs for camera segments (#7329, spec §6.4 and D5, D10).

The camera bucket's keys stay in the recorder pods (D10), so the recorders sign the playlist's
segment URLs and the API builds the playlist around them. One call signs many objects with one
date and one lifetime: every URL then shares its query but for `X-Amz-Signature`, so the answer
is that shared part and one signature per key, small enough for a Temporal payload over a long
print (a 10-hour print is about 9000 segments of 4 s).

The signature is AWS Signature Version 4 in the query string, as botocore's
`generate_presigned_url` writes it for a path-style client
(https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html);
`tests/camera/test_presign.py` checks each URL against botocore's at the same instant. A key
must be URL-safe as it is (`SAFE_KEY`), so no key needs encoding: the recorder writes only such
keys (`uploads.py` `object_key`)."""

from __future__ import annotations

import hashlib
import hmac
import re
from dataclasses import dataclass
from datetime import UTC, datetime
from urllib.parse import quote, urlsplit

#: A key the playlist can name as it is: `uploads.object_key`'s characters.
SAFE_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9/._-]{0,1023}")
#: The longest lifetime a URL gets: S3's own limit for SigV4 is 7 days.
MAX_EXPIRES_S = 7 * 24 * 3600
#: The most keys one call signs.
MAX_KEYS = 20000
ALGORITHM = "AWS4-HMAC-SHA256"


class PresignRefusedError(ValueError):
    """A key or a lifetime this module does not sign."""


@dataclass(frozen=True)
class Presigned:
    """`base` + key + ``?`` + `query` + ``&X-Amz-Signature=`` + signature is each key's URL."""

    base: str
    query: str
    signatures: list[str]
    expires_at: datetime


def _hmac(key: bytes, text: str) -> bytes:
    return hmac.new(key, text.encode(), hashlib.sha256).digest()


def presign_gets(
    *,
    endpoint: str,
    bucket: str,
    region: str,
    access_key: str,
    secret_key: str,
    keys: list[str],
    expires_s: int,
    now: datetime,
) -> Presigned:
    """Sign a GET of each key in ``bucket`` at path-style ``endpoint`` for ``expires_s``."""
    if not 1 <= expires_s <= MAX_EXPIRES_S:
        raise PresignRefusedError(f"a lifetime of {expires_s} s is outside 1 to {MAX_EXPIRES_S} s")
    if len(keys) > MAX_KEYS:
        raise PresignRefusedError(f"{len(keys)} keys is more than {MAX_KEYS}")
    for key in keys:
        if not SAFE_KEY.fullmatch(key) or "//" in key or "/./" in key or "/../" in key:
            raise PresignRefusedError("a key is not one the recorder writes")
    parts = urlsplit(endpoint)
    host = parts.netloc
    at = now.astimezone(UTC)
    amz_date = at.strftime("%Y%m%dT%H%M%SZ")
    day = at.strftime("%Y%m%d")
    scope = f"{day}/{region}/s3/aws4_request"
    query = "&".join(
        f"{name}={quote(value, safe='-_.~')}"
        for name, value in (
            ("X-Amz-Algorithm", ALGORITHM),
            ("X-Amz-Credential", f"{access_key}/{scope}"),
            ("X-Amz-Date", amz_date),
            ("X-Amz-Expires", str(expires_s)),
            ("X-Amz-SignedHeaders", "host"),
        )
    )
    signing = f"AWS4{secret_key}".encode()
    for part in (day, region, "s3", "aws4_request"):
        signing = _hmac(signing, part)
    root = parts.path.rstrip("/")
    signatures = []
    for key in keys:
        canonical = "\n".join(
            ("GET", f"{root}/{bucket}/{key}", query, f"host:{host}", "", "host", "UNSIGNED-PAYLOAD")
        )
        to_sign = "\n".join(
            (ALGORITHM, amz_date, scope, hashlib.sha256(canonical.encode()).hexdigest())
        )
        signatures.append(hmac.new(signing, to_sign.encode(), hashlib.sha256).hexdigest())
    return Presigned(
        base=f"{parts.scheme}://{host}{root}/{bucket}/",
        query=query,
        signatures=signatures,
        expires_at=datetime.fromtimestamp(at.timestamp() + expires_s, UTC),
    )
